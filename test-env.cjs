const {randomBytes}=require('node:crypto')
console.log('export PAYRAKO_ENV=sandbox')
console.log('export PAYRAKO_VAULT_KEYS=test:'+randomBytes(32).toString('hex'))
for(const name of ['API_KEY','AUDITOR_KEY','SECOND_KEY','SIGNING_KEY','SECOND_SIGNING_KEY','CHECKOUT_KEY']){
 console.log('export '+name+'='+randomBytes(32).toString('hex'))
}
